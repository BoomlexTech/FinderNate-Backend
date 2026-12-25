import { isAppStoreConfigured } from '../config/appStore.config.js';
import { DEFAULT_IOS_PURCHASES, SETTING_KEYS } from '../constants/settings.js';
import { getSettingValue } from './appSettings.utils.js';

/**
 * Is anything for sale in the iPhone app right now?
 *
 * Both halves have to be true: the server can check purchases with Apple, and an
 * admin has switched them on (IOS_PURCHASES_ENABLED, off until somebody does). It
 * decides what the app OFFERS. A purchase that has already been paid is confirmed
 * whatever this says, because switching sales off must not keep somebody's money.
 */
export const iosPurchasesOn = async () =>
    isAppStoreConfigured() &&
    (await getSettingValue(SETTING_KEYS.IOS_PURCHASES_ENABLED, DEFAULT_IOS_PURCHASES)) === true;
