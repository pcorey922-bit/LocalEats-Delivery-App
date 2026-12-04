package com.rocoeats.app;

import android.content.Intent;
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
        pending.set(true);
        notifyListeners("authReturn", new JSObject());
    }

    @PluginMethod
    public void consume(PluginCall call) {
        JSObject result = new JSObject();
        result.put("pending", pending.getAndSet(false));
        call.resolve(result);
    }
}
