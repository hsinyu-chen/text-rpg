/** KVStore key of the relay's address. */
export const BRIDGE_URL_KEY = 'app_debug_bridge_url';

/** KVStore key of whether the bridge connects. */
export const BRIDGE_ENABLED_KEY = 'app_debug_bridge_enabled';

/** KVStore key of the id this browser has at the relay, which keeps one connection per id. */
export const BRIDGE_CLIENT_ID_KEY = 'app_debug_bridge_client_id';

/** KVStore key of whether the relay may run code in the page. */
export const BRIDGE_EVAL_ENABLED_KEY = 'app_debug_bridge_eval_enabled';

/** Every stored setting of the bridge: each browser has its own. */
export const BRIDGE_KEYS: readonly string[] = [BRIDGE_URL_KEY, BRIDGE_ENABLED_KEY, BRIDGE_CLIENT_ID_KEY, BRIDGE_EVAL_ENABLED_KEY];
