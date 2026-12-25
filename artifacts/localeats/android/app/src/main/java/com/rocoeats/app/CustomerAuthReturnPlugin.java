package com.rocoeats.app;

import android.content.Intent;
import android.util.Log;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "RoCoEatsCustomerAuthReturn")
public class CustomerAuthReturnPlugin extends Plugin {
    private final AtomicBoolean pending = new AtomicBoolean();

    @Override
    public void load() {
        capture(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        capture(intent);
    }

    private void capture(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        String data = intent.getDataString();
        if (!"rocoeats://auth".equals(data) && !"rocoeats://auth/".equals(data)) return;
        diagnostic("captured");
        pending.set(true);
        notifyListeners("authReturn", new JSObject());
    }

    @PluginMethod
    public void consume(PluginCall call) {
        JSObject result = new JSObject();
        boolean captured = pending.getAndSet(false);
        if (captured) diagnostic("consumed");
        result.put("pending", captured);
        call.resolve(result);
    }

    @PluginMethod
    public void reportRoute(PluginCall call) {
        String result = call.getString("result", "");
        switch (result) {
            case "navigated":
            case "existing_session":
            case "pending_approval":
            case "url_rejected":
            case "listener_disposed":
                diagnostic(result);
                break;
        }
        call.resolve();
    }

    private void diagnostic(String stage) {
        if ("com.rocoeats.app.staging".equals(getContext().getPackageName())) {
            Log.i("RoCoEatsAuthReturn", stage);
        }
    }
}
