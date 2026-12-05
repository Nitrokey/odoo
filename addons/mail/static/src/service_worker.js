/* eslint-env serviceworker */
/* eslint-disable no-restricted-globals */

/**
 * Encode an ArrayBuffer as a base64url string without padding.
 * Mirrors _arrayBufferToBase64() in webclient.js, but uses the global btoa()
 * instead of window.btoa() since window is not available in service workers.
 *
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
function arrayBufferToBase64Url(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

async function openDiscussChannel(channelId, action) {
    const discussURLRegexes = [
        new RegExp("/odoo/discuss"),
        new RegExp(`/odoo/\\d+/action-${action}`),
        new RegExp(`/odoo/action-${action}`),
    ];
    let targetClient;
    for (const client of await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
    })) {
        if (!targetClient || discussURLRegexes.some((r) => r.test(new URL(client.url).pathname))) {
            targetClient = client;
        }
    }
    if (!targetClient) {
        targetClient = await self.clients.openWindow(
            `/odoo/action-${action}?active_id=discuss.channel_${channelId}`
        );
    }
    await targetClient.focus();
    targetClient.postMessage({ action: "OPEN_CHANNEL", data: { id: channelId } });
}

async function openRecord(model, resId) {
    const targetClient = (
        await self.clients.matchAll({ type: "window", includeUncontrolled: true })
    ).find((client) => /^\/(odoo|scoped_app)(\/|$)/.test(new URL(client.url).pathname));
    if (!targetClient) {
        const modelPath = model.includes(".") ? model : `m-${model}`;
        await self.clients.openWindow(`/odoo/${modelPath}/${resId}`);
        return;
    }
    await targetClient.focus();
    if (model && resId) {
        targetClient.postMessage({ action: "OPEN_RECORD", data: { id: resId, model } });
    }
}

self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    if (event.notification.data) {
        const { action, model, res_id } = event.notification.data;
        if (model === "discuss.channel") {
            event.waitUntil(openDiscussChannel(res_id, action));
        } else {
            event.waitUntil(openRecord(model, res_id));
        }
    }
});
self.addEventListener("push", (event) => {
    const notification = event.data.json();
    event.waitUntil(handlePushEvent(notification));
});

/** @type {Map<string, Function>} string is correlationId and Function is handler */
self.handlePushEventMessageFns = new Map();

self.addEventListener("message", ({ data }) => {
    const { type, payload } = data;
    if (type === "notification-display-response") {
        const fn = self.handlePushEventMessageFns.get(payload.correlationId);
        if (fn) {
            self.handlePushEventMessageFns.delete(payload.correlationId);
            fn({ data });
        }
    }
});

async function handlePushEvent(notification) {
    const { model, res_id, message_id } = notification.options?.data || {};
    const correlationId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let timeoutId;
    let promResolve;
    const onHandlePushEventMessage = ({ data = {} }) => {
        const { type, payload } = data;
        if (type === "notification-display-response" && payload.correlationId === correlationId) {
            clearTimeout(timeoutId);
            promResolve?.();
        }
    };
    return new Promise((resolve) => {
        promResolve = resolve;
        self.handlePushEventMessageFns.set(correlationId, onHandlePushEventMessage);
        self.clients.matchAll({ includeUncontrolled: true, type: "window" }).then((clients) => {
            clients.forEach((client) =>
                client.postMessage({
                    type: "notification-display-request",
                    payload: { correlationId, model, res_id, message_id },
                })
            );
        });
        timeoutId = setTimeout(() => {
            resolve(self.registration.showNotification(notification.title, notification.options));
        }, 500);
    });
}
async function postPushDevice(route, params) {
    const response = await fetch(route, {
        headers: {
            "Content-type": "application/json",
        },
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "call", params }),
        method: "POST",
        credentials: "include",
    });
    return response.json();
}
self.addEventListener("pushsubscriptionchange", (event) => {
    if (!event.oldSubscription) {
        return;
    }
    event.waitUntil(
        (async () => {
            const subscription = await self.registration.pushManager.subscribe(
                event.oldSubscription.options
            );
            const params = {
                ...subscription.toJSON(),
                vapid_public_key: arrayBufferToBase64Url(subscription.options.applicationServerKey),
                previousEndpoint: event.oldSubscription.endpoint,
            };
            const refreshed = await postPushDevice("/web/push/device/refresh", params).catch(
                () => null
            );
            if (!refreshed?.result?.success) {
                await postPushDevice("/web/push/device/register", params);
            }
        })()
    );
});
