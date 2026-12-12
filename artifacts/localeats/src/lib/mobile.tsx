import {createPushTokenRefresh} from './push-token-refresh';
import { nativeStep } from './native-startup';
import pushPolicy from '../../../../config/native-push-policy.json';
import { readNativeRequest } from './native-auth-request';
import { mobileReturnRoute, mobileCallbackRoute, notificationTarget } from "./mobile-return";
import { readGuestToken } from "./guest-session";
import { useEffect, useRef } from "react";
import { useAuth } from "./auth";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { PushNotifications } from "@capacitor/push-notifications";
import { customFetch } from "../../../../lib/api-client-react/src/custom-fetch";
type PushEnrollment = { signal?: AbortSignal; promise: Promise<void>; cancel: () => void };
let registration: PushEnrollment | null = null;
let registrationGeneration = 0;
let cancelTokenRefresh:()=>void=()=>{};
const optedOutKey='rocoeats-push-opted-out';
let optedOutInMemory=false;
type AuthReturnOutcome = "navigated" | "existing_session" | "pending_approval" | "url_rejected" | "listener_disposed";
const customerAuthReturn = registerPlugin<{
  consume(): Promise<{ pending: boolean }>;
  reportRoute(input: { result: AuthReturnOutcome }): Promise<void>;
  addListener(event: "authReturn", listener: () => void): Promise<PluginListenerHandle>;
}>("RoCoEatsCustomerAuthReturn");
export function cancelPushRegistration() { registration?.cancel(); }
export function registerPush(options: { signal?: AbortSignal } = {}): Promise<void> {
  if (!Capacitor.isNativePlatform()) return Promise.reject(new Error('Mobile push enrollment requires the Android or iOS app. In-app notifications remain available.'));
  if (options.signal?.aborted) return Promise.reject(options.signal.reason);
  if (registration?.signal === options.signal && registration) return registration.promise;
  registration?.cancel();
  cancelTokenRefresh();
  registrationGeneration++;
  const controller = new AbortController(), signal = controller.signal;
  const cancel = () => controller.abort(new Error('Push registration canceled because the account or screen changed. Retry while signed in.'));
  options.signal?.addEventListener('abort', cancel, {once:true});
  const handles: Array<{remove: () => Promise<void>}> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort!: () => void;
  const stopped = new Promise<never>((_,reject) => {
    rejectAbort = () => reject(signal.reason);
    signal.addEventListener('abort',rejectAbort,{once:true});
  });
  const keep = async (pending: Promise<{remove: () => Promise<void>}>) => {
    const handle = await pending;
    if (signal.aborted) { void handle.remove().catch(()=>{}); signal.throwIfAborted(); }
    handles.push(handle);
  };
  // Bound enrollment from configuration/permission onward, including native
  // promises that never resolve before token listeners have been installed.
  timer = setTimeout(() => controller.abort(new Error('Device registration timed out. Registration is unconfirmed; retry or disable push for this device.')),15000);
  const work = (async () => {
    signal.throwIfAborted();
    const config = await customFetch<{android:boolean;ios:boolean}>('/api/notification-devices/config',{signal});
    signal.throwIfAborted();
    const platform = Capacitor.getPlatform() === 'ios' ? 'ios' : 'android';
    if (!config[platform]) throw new Error('Mobile push needs external service configuration. In-app notifications are available.');
    const permission = await PushNotifications.requestPermissions();
    signal.throwIfAborted();
    if (permission.receive !== 'granted') throw new Error('Notification permission was not granted');
    if (platform === 'android') {
      await PushNotifications.createChannel({...pushPolicy.androidChannel,importance:4,visibility:0,vibration:true});
      signal.throwIfAborted();
    }
    const appId = (await App.getInfo()).id;
    signal.throwIfAborted();
    let resolveToken!: () => void, rejectToken!: (error:unknown) => void, claimed = false;
    const received = new Promise<void>((resolve,reject) => {resolveToken=resolve;rejectToken=reject;});
    // May abort while native listener creation itself is still pending.
    void received.catch(()=>{});
    const abortToken = () => rejectToken(signal.reason);
    signal.addEventListener('abort',abortToken,{once:true});
    try {
      await keep(PushNotifications.addListener('registration', token => {
        if (signal.aborted || claimed) return;
        claimed = true;
        void (async () => {
          signal.throwIfAborted();
          // Retain a revocation handle BEFORE the request: a lost response is
          // unconfirmed enrollment, not proof the server did not commit it.
          localStorage.setItem('rocoeats-push-pending-token',token.value);
          const result = await customFetch<{deviceId?:string}>('/api/notification-devices',{
            method:'POST',signal,body:JSON.stringify({token:token.value,platform,appId}),
          });
          signal.throwIfAborted();
          localStorage.setItem('rocoeats-push-token',token.value);
          localStorage.removeItem(optedOutKey);
          localStorage.setItem('rocoeats-push-consent','true');
          if (result.deviceId) localStorage.setItem('rocoeats-push-device-id',result.deviceId);
          else localStorage.removeItem('rocoeats-push-device-id');
          if (localStorage.getItem('rocoeats-push-pending-token')===token.value) localStorage.removeItem('rocoeats-push-pending-token');
          optedOutInMemory=false;
          resolveToken();
        })().catch(rejectToken);
      }));
      await keep(PushNotifications.addListener('registrationError', () => rejectToken(new Error('Native push registration failed. Check Firebase/APNs setup.'))));
      signal.throwIfAborted();
      await Promise.all([PushNotifications.register(),received]);
    } finally { signal.removeEventListener('abort',abortToken); }
  })();
  let active: PushEnrollment;
  const promise = Promise.race([work,stopped]).finally(() => {
    controller.abort(new Error('Push registration ended. Retry if enrollment is unconfirmed.'));
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort',cancel);
    signal.removeEventListener('abort',rejectAbort);
    for (const handle of handles) void handle.remove().catch(()=>{});
    if (registration === active) registration = null;
  });
  active = {signal:options.signal,promise,cancel}; registration=active;
  return promise;
}
export async function unregisterPush() {
  // Cancel first; storage errors must not prevent native/server opt-out attempts.
  optedOutInMemory=true;
  cancelTokenRefresh();
  cancelPushRegistration();
  let failure:unknown;
  let token:string|null=null,deviceId:string|null=null,pendingToken:string|null=null;
  try{localStorage.removeItem('rocoeats-push-consent');localStorage.setItem(optedOutKey,'true');}catch(error){failure=error;}
  try{token=localStorage.getItem('rocoeats-push-token');deviceId=localStorage.getItem('rocoeats-push-device-id');pendingToken=localStorage.getItem('rocoeats-push-pending-token');}catch(error){failure??=error;}
  if(!token&&!deviceId&&!pendingToken&&!failure)return;
  const generation=++registrationGeneration;
  async function bounded<T>(operation: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    try { return await nativeStep('NATIVE_PUSH_REMOVAL_TIMEOUT', () => operation(controller.signal), controller.signal); }
    finally { controller.abort(); }
  }
  for (const target of [deviceId ? {deviceId} : token ? {token} : null, pendingToken ? {token:pendingToken} : null]) {
    if (!target) continue;
    try { await bounded(signal => customFetch('/api/notification-devices',{method:'DELETE',signal,body:JSON.stringify(target)})); }
    catch (error) { failure ??= error; }
  }
  // Do not clear the saved registration when the server could not revoke it.
  // This retains an explicit retry instead of reporting a false opt-out.
  try { if (Capacitor.isNativePlatform()) await bounded(() => PushNotifications.unregister()); }
  catch (error) { failure ??= error; }
  if (!failure && (generation !== registrationGeneration ||
      localStorage.getItem('rocoeats-push-token') !== token ||
      localStorage.getItem('rocoeats-push-device-id') !== deviceId ||
      localStorage.getItem('rocoeats-push-pending-token') !== pendingToken)) {
    failure = new Error('Device registration changed during removal. Refresh notification status before retrying.');
  }
  if (!failure) {
    localStorage.removeItem("rocoeats-push-token");
    localStorage.removeItem('rocoeats-push-device-id');
    localStorage.removeItem('rocoeats-push-pending-token');
  }
  if (failure) throw failure;
}
export function MobileLifecycle() {
  const {isSignedIn,userId}=useAuth();
  const signedIn=useRef(isSignedIn);signedIn.current=isSignedIn;
  const principal=useRef(userId);principal.current=userId;
  const [, navigate] = useLocation();
  const client = useQueryClient();
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let disposed = false;
    const handles: Array<{ remove: () => Promise<void> }> = [];
    const retain = async (
      promise: Promise<{ remove: () => Promise<void> }>,
    ) => {
      try {
        const handle = await promise;
        if (disposed) await handle.remove();
        else handles.push(handle);
      } catch {
        // A missing optional native/push capability must not reject app startup.
        // Permission/configuration and actual push receipt are reported separately.
      }
    };
    const refresh =
      Capacitor.getPlatform() === "android" || Capacitor.getPlatform() === "ios"
        ? createPushTokenRefresh({
            active: () =>
              !disposed &&
              signedIn.current === true &&
              !!userId &&
              principal.current === userId,
            manual: () => registration !== null,
            saved: () => {
              try {
                return {
                  id: localStorage.getItem("rocoeats-push-device-id"),
                  optedOut:
                    optedOutInMemory || localStorage.getItem(optedOutKey) === "true" ||
                    localStorage.getItem("rocoeats-push-consent") !== "true",
                };
              } catch {
                return { id: null, optedOut: true };
              }
            },
            platform: Capacitor.getPlatform() === "ios" ? "ios" : "android",
            permission: async () =>
              (await PushNotifications.checkPermissions()).receive === "granted",
            appId: async () => {
              const id = (await App.getInfo()).id;
              const base =
                import.meta.env.VITE_APP_AUDIENCE === "driver"
                  ? "com.rocoeats.driver"
                  : "com.rocoeats.app";
              if (id !== base && id !== base + ".staging")
                throw Error("Unexpected native app");
              return id;
            },
            configured: async (signal) => {
              const config = await customFetch<{
                android: boolean;
                ios: boolean;
                tokenRefreshVersion?: number;
              }>("/api/notification-devices/config", { signal });
              return (
                config.tokenRefreshVersion === 1 &&
                (Capacitor.getPlatform() === "ios"
                  ? config.ios === true
                  : config.android === true)
              );
            },
            lookup: (id, signal) =>
              customFetch("/api/notification-devices/" + id, { signal }),
            rotate: (id, token, appId, signal) =>
              customFetch("/api/notification-devices/" + id, {
                method: "PUT",
                signal,
                body: JSON.stringify({
                  token,
                  appId,
                  platform: Capacitor.getPlatform() === "ios" ? "ios" : "android",
                }),
              }),
            register: () => PushNotifications.register(),
            save: (token) => localStorage.setItem("rocoeats-push-token", token),
            changed: (failed) => {
              client.setQueryData(["push-token-refresh", userId], {
                unconfirmed: failed,
              });
              void client.invalidateQueries({
                queryKey: ["push-device-registration", userId],
              });
            },
          })
        : null;
    const cancel = () => refresh?.cancel();
    cancelTokenRefresh = cancel;
    if (refresh) {
      void retain(PushNotifications.addListener('registrationError',()=>refresh.failed()));
      void retain(
        PushNotifications.addListener("registration", (token) =>
          refresh.receive(token.value),
        ),
      );
      void refresh.recover();
    }
    void retain(
      App.addListener("appStateChange", (state) => {
        if (state.isActive){void client.invalidateQueries();void refresh?.recover();}
      }),
    );
    const returnToApp=async(raw:string): Promise<AuthReturnOutcome>=>{
      const audience=import.meta.env.VITE_APP_AUDIENCE === 'driver' ? 'driver' : 'customer';
      const hasGuest=!!readGuestToken()&&!signedIn.current;
      if (!mobileReturnRoute(raw,hasGuest,audience)) return "url_rejected";
      // Native dismissal can fail or never settle. It is not an auth prerequisite.
      void Browser.close().catch(()=>{}); if(disposed)return "listener_disposed";
      const hasSession = signedIn.current === true;
      const route=mobileCallbackRoute(raw,hasGuest,audience,hasSession,!!readNativeRequest());
      if(route) navigate(route); void client.invalidateQueries();
      if (route) return "navigated";
      return hasSession ? "existing_session" : "pending_approval";
    };
    void retain(App.addListener("appUrlOpen",event=>returnToApp(event.url)));
    void App.getLaunchUrl().then(result=>{if(result&&!disposed)void returnToApp(result.url);}).catch(()=>{});
    if (Capacitor.getPlatform() === "android" && import.meta.env.VITE_APP_AUDIENCE !== "driver") {
      const consume = async () => {
        try {
          const result = await customerAuthReturn.consume();
          if (!result.pending) return;
          const outcome = disposed ? "listener_disposed" : await returnToApp("rocoeats://auth");
          void customerAuthReturn.reportRoute({ result: outcome }).catch(() => {});
        } catch {
          // Earlier Android versions continue to use the standard App bridge.
        }
      };
      const listener = customerAuthReturn.addListener("authReturn", () => void consume());
      void retain(listener);
      void listener.then(consume).catch(() => {});
    }
    void retain(
      PushNotifications.addListener(
        "pushNotificationReceived",
        () => {
          if (!disposed) void client.invalidateQueries({ queryKey: ["notifications"] });
        },
      ),
    );
    void retain(
      PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => {
        if (disposed) return;
        const target = notificationTarget(notification.data?.notificationId);
        navigate(target ? `/notifications?notice=${target}` : "/notifications");
        void client.invalidateQueries();
      }),
    );
    return () => {
      disposed = true;refresh?.stop();if(cancelTokenRefresh===cancel)cancelTokenRefresh=()=>{};
      for (const handle of handles) void handle.remove();
    };
  }, [client, navigate, userId]);
  return null;
}
